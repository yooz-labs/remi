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
import { createIdentity } from '@remi/shared';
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
        await alert('There is unsent text in the terminal. Send or clear it there first.');
        expect(await box.text.inputValue()).toBe('Run the tests.');
        await claude.shoot('tui-busy');
        expect(child.requests).toMatchObject({ typed: 0, structured: 0, inserts: 0 });
        await claude.close();

        await fixture.child('agy').command('busy');
        const agy = await open('agy');
        await agy.box.write('Summarize the changes.');
        await agy.page
          .getByRole('alert')
          .filter({ hasText: 'The agent is working. Your message was not sent.' })
          .waitFor();
        expect(await agy.box.text.inputValue()).toBe('Summarize the changes.');
        expect(await agy.page.getByRole('button', { name: 'Add image' }).count()).toBe(0);
        await agy.shoot('busy');
        await agy.child.command('idle');
        await agy.page.waitForTimeout(400);
        expect(await agy.child.written()).toBe('');
        // The person sends it again, from the notice when it offers that, or from the box.
        const again = agy.page.getByRole('button', { name: 'Send again' });
        await ((await again.count()) > 0 ? again : agy.box.send).click();
        await agy.page.getByText('Typed into Antigravity').waitFor();
        expect(await agy.box.text.inputValue()).toBe('');
        await agy.close();

        await fixture.child('opencode').command('busy');
        const queues = await open('opencode');
        await queues.box.write('Then update the changelog.');
        await queues.page.getByText('Queued. It will be sent when this turn ends.').waitFor();
        expect(await queues.box.text.inputValue()).toBe('');
        await queues.shoot('queued');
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

/** How far the page is wider than the window. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  );
}
