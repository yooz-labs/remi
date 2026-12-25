/**
 * Headless Chromium verification and screenshots of chat history images (ADR 0054) from the real
 * components: one, three, nine images, loading (zero layout jump), every refusal, One line, and
 * dialog (keyboard navigation, Escape, focus return), light and dark, at 390 and 1280 pixels.
 *
 * Run with `REMI_BROWSER_TESTS=1`, or by running this file directly.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type AppBrowser, startAppBrowser } from '../helpers/app-browser';

const enabled =
  process.env['REMI_BROWSER_TESTS'] === '1' ||
  process.argv.some((arg) => arg.includes('chat-media-browser.test.ts'));
const browserTest = enabled ? test : test.skip;

let directory: string;
let artifacts: string;
let browser: AppBrowser;

beforeAll(async () => {
  if (!enabled) return;
  directory = mkdtempSync(join(tmpdir(), 'remi-chat-media-'));
  artifacts = process.env['REMI_BROWSER_ARTIFACTS'] ?? join(directory, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  browser = await startAppBrowser(directory);
}, 120_000);

afterAll(async () => {
  if (!enabled) return;
  await browser?.close();
  rmSync(directory, { recursive: true, force: true });
}, 60_000);

const focusName = (page: Page) =>
  page.evaluate(() => {
    const { activeElement: active } = document;
    return active?.getAttribute('aria-label') ?? active?.querySelector('img')?.alt ?? active?.textContent;
  });

const settle = async (page: Page) => {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
};

for (const width of [390, 1280]) {
  for (const theme of ['light', 'dark']) {
    browserTest(
      `renders every chat media state cleanly at ${width}px in ${theme}`,
      async () => {
        const { page, close } = await browser.page({ width, height: width === 390 ? 844 : 800 });
        const open = async (state: string) => {
          await page.goto(
            `${browser.origin}/tests/browser/chat-media-harness.html?state=${state}&theme=${theme}`,
          );
          await page.locator('html[data-ready]').waitFor();
        };
        const shoot = async (name: string) => {
          await settle(page);
          await page.screenshot({ path: join(artifacts, `${name}-${width}-${theme}.png`) });
        };

        // 1. One image (plus person's own image)
        await open('one');
        await page.locator('[data-history-image=ready] img').first().waitFor();
        await shoot('one');
        const singleBox = await page
          .locator('[aria-label="Image from agent"] button')
          .first()
          .boundingBox();
        expect(singleBox?.height ?? 999).toBeLessThanOrEqual(112.5);
        expect(singleBox?.width ?? 999).toBeLessThanOrEqual(200.5);

        // 2. Three images in one 68px row
        await open('three');
        await page.locator('[data-history-image=ready] img').first().waitFor();
        await shoot('three');
        const threeBoxes = await page
          .locator('[aria-label="Images from agent"] button')
          .evaluateAll((all) =>
            all.map((el) => {
              const r = el.getBoundingClientRect();
              return { top: Math.round(r.top), height: Math.round(r.height) };
            }),
          );
        expect(new Set(threeBoxes.map((b) => b.top)).size).toBe(1);
        for (const b of threeBoxes) expect(b.height).toBeLessThanOrEqual(68);

        // 3. Nine images ending in +N with "Show older images"
        await open('nine');
        await page.getByRole('button', { name: 'Show older images' }).waitFor();
        await page.getByRole('button', { name: /^Show \d+ more images$/ }).waitFor();
        await shoot('nine');

        // 4. Dialog opened from +N on nine images
        await page.getByRole('button', { name: /^Show \d+ more images$/ }).click();
        await page.getByRole('dialog').waitFor();
        await shoot('dialog');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });

        // 5. Loading: quiet tile (<400 ms, no spinner) and >400 ms tile (with spinner), no jump when ready
        await open('loading');
        await page.locator('[data-history-image=loading]').first().waitFor();
        expect(await page.locator('[data-history-spinner]').count()).toBe(1);
        const beforeRect = await page.getByText('Both screenshots are ready').boundingBox();
        await shoot('loading');
        await page.evaluate(() => (window as unknown as { __finishLoading(): void }).__finishLoading());
        await page.locator('[data-history-image=ready] img').waitFor();
        const afterRect = await page.getByText('Both screenshots are ready').boundingBox();
        // Zero layout jump when the image arrives!
        expect(Math.abs((afterRect?.y ?? 0) - (beforeRect?.y ?? 0))).toBeLessThanOrEqual(1);

        // 6. All refusals
        await open('refusals');
        await page.getByText('This image is no longer in the history.').waitFor();
        await page.getByText('This kind of image cannot be shown here.').first().waitFor();
        await page.getByText('Could not load the image.').waitFor();
        await page.getByRole('button', { name: 'Try again' }).waitFor();
        await shoot('refusals');

        // 7. One line: no img rendered until tapped
        await open('line');
        await page.getByRole('button', { name: '3 images' }).waitFor();
        expect(await page.locator('img').count()).toBe(0);
        await shoot('line');

        await close();
        expect(browser.errors).toEqual([]);
      },
      240_000,
    );
  }
}

browserTest(
  'keyboard opens dialog, navigates within row, closes on Escape, and returns focus',
  async () => {
    const { page, close } = await browser.page({ width: 390, height: 844 });
    await page.goto(`${browser.origin}/tests/browser/chat-media-harness.html?state=three&theme=light`);
    await page.locator('html[data-ready]').waitFor();

    const second = page.getByRole('button', { name: 'Image, 2 of 3' });
    await second.locator('img').waitFor();
    await second.focus();
    await page.keyboard.press('Enter');

    const dialog = (name: string) => page.getByRole('dialog', { name });
    await dialog('Image, 2 of 3').waitFor();
    expect(await focusName(page)).toBe('Close image');

    for (const [key, pos] of [
      ['ArrowRight', 3],
      ['ArrowRight', 3],
      ['ArrowLeft', 2],
      ['ArrowLeft', 1],
      ['ArrowLeft', 1],
    ] as const) {
      await page.keyboard.press(key);
      await dialog(`Image, ${pos} of 3`).waitFor();
    }

    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    expect(await focusName(page)).toBe('Image, 2 of 3');

    // One line: tapping opens dialog and triggers load for the shown image
    await page.goto(`${browser.origin}/tests/browser/chat-media-harness.html?state=line&theme=dark`);
    await page.locator('html[data-ready]').waitFor();
    expect(await page.locator('img').count()).toBe(0);
    await page.getByRole('button', { name: '3 images' }).click();
    await dialog('Image, 1 of 3').waitFor();
    await page.locator('dialog img').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    expect(await focusName(page)).toBe('3 images');

    await close();
    expect(browser.errors).toEqual([]);
  },
  120_000,
);
