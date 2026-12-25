/**
 * The message box as a person sees it (ADR 0053): the real app in headless Chromium against U2's
 * composer fixture, one PNG per state and width in `$REMI_BROWSER_ARTIFACTS`. Every text is synthetic.
 * Run with `REMI_BROWSER_TESTS=1`.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type AgentStatus, type UUID, createIdentity, createSessionUpdate } from '@remi/shared';
import { PNG } from '../../../daemon/tests/helpers/composer-client.ts';
import {
  type ComposerFixture,
  type ComposerHarness,
  startComposerFixture,
} from '../../../daemon/tests/helpers/composer-fixture.ts';
import { type AppBrowser, messageBox, startAppBrowser } from '../helpers/app-browser';

const enabled = process.env['REMI_BROWSER_TESTS'] === '1';
const browserTest = enabled ? test : test.skip;
const SIZES = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
];
let directory: string;
let artifacts: string;
let browser: AppBrowser;

beforeAll(async () => {
  if (!enabled) return;
  directory = mkdtempSync(join(tmpdir(), 'remi-composer-browser-'));
  artifacts = process.env['REMI_BROWSER_ARTIFACTS'] ?? join(directory, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  browser = await startAppBrowser(directory);
}, 60_000);
afterAll(async () => {
  if (!enabled) return;
  await browser?.close();
  rmSync(directory, { recursive: true, force: true });
}, 30_000);

for (const viewport of SIZES)
  browserTest(
    `every state at ${viewport.width}x${viewport.height}`,
    async () => {
      const identity = await createIdentity();
      const fixture: ComposerFixture = await startComposerFixture({
        mode: 'direct',
        harnesses: ['claude', 'agy', 'opencode'],
        devices: [identity.publicKey],
      });
      const open = async (harness: ComposerHarness) => {
        const child = fixture.child(harness);
        const app = await browser.open({ identity, port: child.port, viewport });
        const { page } = app;
        const box = messageBox(page);
        const shoot = async (state: string) => {
          await page.evaluate(() => document.fonts.ready);
          // Let the last transition end, so that a state is not drawn half way.
          await page.waitForTimeout(300);
          expect(await overflow(page)).toBe(0);
          await page.screenshot({
            path: join(artifacts, `${state}-${viewport.width}.png`),
            // The pictures are for a pull request, and this Mac's name is not synthetic.
            mask: [page.getByText(hostname().split('.')[0] ?? '')],
            maskColor: '#bbbbbb',
          });
        };
        await page.getByText('work', { exact: true }).first().click();
        await box.text.and(page.locator(':enabled')).waitFor();
        return { ...app, child, box, shoot };
      };
      try {
        const claude = await open('claude');
        const { page, box, child } = claude;
        const alert = (text: string) =>
          page.getByRole('alert').filter({ hasText: text }).first().waitFor();
        const picker = page.getByRole('button', { name: 'Add image' });
        await picker.waitFor();
        await claude.shoot('ready');

        await box.text.fill('What is in this picture?');
        await box.addImage('diagram.png', PNG);
        await claude.shoot('image-chip');

        await child.command('hold');
        await box.send.click();
        await alert('Answer the waiting prompt first. Your message was not sent.');
        expect(await box.text.inputValue()).toBe('What is in this picture?');
        expect(await page.locator('[data-composer-image=staged]').count()).toBe(1);
        await claude.shoot('prompt-up');
        await child.command('release');
        await page.getByRole('button', { name: 'Dismiss refusal' }).click();

        // The app connects again by itself. The image does not come back, and the text does not go.
        await child.command('close-child');
        await page.locator('[data-composer-image=expired]').waitFor();
        await page.getByText('Image expired. Add it again.').waitFor();
        await box.text.and(page.locator(':enabled')).waitFor();
        expect(await box.text.inputValue()).toBe('What is in this picture?');
        // Send is off while the lost image is there, for a person who tries it as well.
        expect(await box.send.getAttribute('aria-disabled')).toBe('true');
        await box.send.click({ force: true });
        await claude.shoot('image-expired');
        expect(child.requests.composer).toBe(1);
        await page.getByRole('button', { name: 'Remove diagram.png' }).click();

        // An open prompt between the paste and the Enter: the text stays in the terminal.
        child.launched.beforeEnter(() => child.command('hold'));
        await box.write('Describe the build.');
        await alert('Some text may be in the terminal. Check it before you send again.');
        await page.getByRole('button', { name: 'Reconnect' }).waitFor();
        await claude.shoot('uncertain');
        await child.command('release');
        await page.getByRole('button', { name: 'Reconnect' }).click();
        await page.getByRole('button', { name: 'Reconnect' }).waitFor({ state: 'detached' });
        await box.text.and(page.locator(':enabled')).waitFor();
        // That text is still in the terminal's own box.
        await box.write('Run the tests.');
        await alert('There may be unsent text in the terminal. Clear it there, or send a short message there.');
        expect(await box.text.inputValue()).toBe('Run the tests.');
        await claude.shoot('tui-busy');
        expect(child.requests).toMatchObject({ typed: 0, structured: 0, inserts: 0 });
        await claude.close();

        // The daemon goes back to v0.9.7 while an image is on the draft.
        const older = await open('claude');
        await older.box.text.fill('What is in this picture?');
        await older.box.addImage('diagram.png', PNG);
        const sendRaw = child.adapter.sendRaw.bind(child.adapter);
        child.adapter.sendRaw = (id, message) =>
          sendRaw(
            id,
            message.type === 'hello_ack'
              ? {
                  ...message,
                  capabilities: (message.capabilities ?? []).filter(
                    (name) => name !== 'unified_composer',
                  ),
                }
              : message,
          );
        await child.command('close-child');
        const hint = older.page.getByText('Remove the image to send the text alone.');
        await hint.waitFor();
        await older.box.text.and(older.page.locator(':enabled')).waitFor();
        expect(await older.page.locator('[data-composer-image=expired]').count()).toBe(1);
        expect(await older.page.getByRole('button', { name: 'Add image' }).count()).toBe(0);
        expect(await older.box.send.getAttribute('aria-disabled')).toBe('true');
        await older.box.send.click({ force: true });
        await older.shoot('older-path-image');
        expect(await older.box.text.inputValue()).toBe('What is in this picture?');
        expect(child.requests.typed).toBe(0);
        await older.page.getByRole('button', { name: 'Remove diagram.png' }).click();
        await hint.waitFor({ state: 'detached' });
        expect(await older.box.send.getAttribute('aria-disabled')).toBeNull();
        await older.box.send.click();
        await older.page.waitForFunction(() => document.querySelector('textarea')?.value === '');
        while (child.requests.typed === 0) await older.page.waitForTimeout(20);
        expect(child.requests).toMatchObject({ typed: 1, structured: 0, inserts: 0 });
        await older.close();

        await fixture.child('agy').command('busy');
        const agy = await open('agy');
        // The daemon says so with every change of the turn, and the fixture leaves that to its user.
        const status = (value: AgentStatus) => {
          for (const { id } of agy.child.adapter.directConnections())
            agy.child.adapter.sendRaw(id, createSessionUpdate(agy.child.sessionId as UUID, value));
        };
        const again = agy.page.getByRole('button', { name: 'Send again', exact: true });
        status('thinking');
        await agy.page.getByText('Working', { exact: true }).first().waitFor();
        await agy.box.write('Summarize the changes.');
        await agy.page
          .getByRole('alert')
          .filter({ hasText: 'The agent is working. Your message was not sent.' })
          .waitFor();
        expect(await agy.box.text.inputValue()).toBe('Summarize the changes.');
        expect(await agy.page.getByRole('button', { name: 'Add image' }).count()).toBe(0);
        expect(await again.count()).toBe(0);
        await agy.shoot('busy');
        await agy.child.command('idle');
        status('idle');
        await again.waitFor();
        await agy.page.waitForTimeout(400);
        expect(await agy.child.written()).toBe('');
        // The notice offers it now, and only the person's tap sends it.
        await again.click();
        await agy.page.getByText('Typed into Antigravity').waitFor();
        expect(agy.child.requests.composer).toBe(2);
        expect(await agy.box.text.inputValue()).toBe('');
        await agy.close();

        await fixture.child('opencode').command('busy');
        const queues = await open('opencode');
        await queues.box.write('Then update the changelog.');
        await queues.page.getByText('Queued. It will be sent when this turn ends.').waitFor();
        expect(await queues.box.text.inputValue()).toBe('');
        await queues.shoot('queued');

        // It is refused after the person typed a line break. That stays, and the message does too.
        await queues.box.text.press('Shift+Enter');
        for (const entry of Reflect.get(Reflect.get(queues.child.composer, 'queue'), 'entries'))
          Reflect.set(entry, 'expiresAt', 0);
        await queues.page.getByText('Empty the message box to put this message back.').waitFor();
        expect(await queues.box.text.inputValue()).toBe('\n');
        const putBack = queues.page.getByRole('button', { name: 'Put back in the message box' });
        expect(await putBack.count()).toBe(0);
        await queues.shoot('refused-newer-draft');
        await queues.box.text.fill('');
        await putBack.waitFor();
        await queues.shoot('refused-put-back');
        await putBack.click();
        await putBack.waitFor({ state: 'detached' });
        expect(await queues.box.text.inputValue()).toBe('Then update the changelog.');
        expect(queues.child.requests.composer).toBe(1);
        await queues.box.send.click();
        await queues.page.getByText('Queued. It will be sent when this turn ends.').waitFor();
        await queues.child.command('close-child');
        await queues.page
          .getByText('Connection lost while queued. Check the session before you send again.')
          .waitFor();
        await queues.shoot('lost-while-queued');
        await queues.close();
        expect(browser.errors).toEqual([]);
      } finally {
        await fixture.stop();
      }
    },
    120_000,
  );

browserTest(
  'a session of a daemon without authentication has a message box and no image picker',
  async () => {
    const identity = await createIdentity();
    const picker = (page: Page) =>
      page.locator('[data-composer-image-input], button[aria-label="Add image"]');
    // The same page over the same harness with authentication, so that the locator proves something.
    for (const [mode, count] of [
      ['no-auth', 0],
      ['direct', 2],
    ] as const) {
      const fixture = await startComposerFixture({
        mode,
        harnesses: ['claude'],
        devices: mode === 'direct' ? [identity.publicKey] : [],
      });
      try {
        const child = fixture.child('claude');
        const viewport = { width: 390, height: 844 };
        const app = await browser.open({ identity, port: child.port, viewport });
        const { page } = app;
        const box = messageBox(page);
        await page.getByText('work', { exact: true }).first().click();
        await box.text.and(page.locator(':enabled')).waitFor();
        expect(await picker(page).count()).toBe(count);
        await box.write('Run the tests.');
        await page.getByText('Typed into Claude').waitFor();
        expect(await picker(page).count()).toBe(count);
        expect(child.requests).toMatchObject({ composer: 1, uploads: 0, typed: 0 });
        await app.close();
      } finally {
        await fixture.stop();
      }
    }
  },
  120_000,
);

/** How far the page is wider than the window. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  );
}
