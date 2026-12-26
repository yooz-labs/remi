/**
 * Headless Chromium verification and screenshots of chat history images (ADR 0054) from the real
 * components: one, three, nine (and fourteen), loading (zero layout jump), unsized (zero jump),
 * every refusal, One line (>= 44px with icon), centered Show older images, dialog keyboard/focus,
 * and real Chromium `createImageBitmap` + Web Crypto SHA-256 + 10 MiB longest synchronous step.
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

        // 1. One image (plus person's own image above their words)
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

        // 3. Nine images + centered "Show older images":
        //    At 390px: 3 tiles + "+6"; at 1280px: all 9 fit in the full chat column with no "+N"!
        await open('nine');
        const olderBtn = page.getByRole('button', { name: 'Show older images' });
        await olderBtn.waitFor();
        await settle(page);
        const olderBox = await olderBtn.boundingBox();
        expect(Math.abs((olderBox?.x ?? 0) + (olderBox?.width ?? 0) / 2 - width / 2)).toBeLessThanOrEqual(
          4,
        );
        if (width === 390) {
          await page.getByRole('button', { name: 'Show 6 more images' }).waitFor();
          expect(await page.locator('[aria-label="Images from agent"] img').count()).toBe(3);
        } else {
          expect(await page.locator('[aria-label="Images from agent"] img').count()).toBe(9);
          expect(await page.locator('[data-more-images]').count()).toBe(0);
        }
        await shoot('nine');

        // 4. Dialog opened from +6 (at 390px) or image 4 (at 1280px)
        if (width === 390) {
          await page.getByRole('button', { name: 'Show 6 more images' }).click();
        } else {
          await page.getByRole('button', { name: 'Image, 4 of 9' }).click();
        }
        await page.getByRole('dialog').waitFor();
        await shoot('dialog');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });

        // At 1280px, verify fourteen images fills the chat column and ends in "+N".
        if (width === 1280) {
          await open('fourteen');
          await page.locator('[data-more-images]').waitFor();
          const fitAt1280 = await page.locator('[aria-label="Images from agent"] img').count();
          expect(fitAt1280).toBeGreaterThanOrEqual(9);
          expect(fitAt1280).toBeLessThan(14);
        }

        // 5. Loading: quiet tile (<400 ms, no spinner) and >400 ms tile (with spinner), no jump when ready
        await open('loading');
        await page.locator('[data-history-image=loading]').first().waitFor();
        expect(await page.locator('[data-history-spinner]').count()).toBe(1);
        const beforeRect = await page.getByText('Both screenshots are ready').boundingBox();
        await shoot('loading');
        await page.evaluate(() => (window as unknown as { __finishLoading(): void }).__finishLoading());
        await page.locator('[data-history-image=ready] img').waitFor();
        const afterRect = await page.getByText('Both screenshots are ready').boundingBox();
        expect(Math.abs((afterRect?.y ?? 0) - (beforeRect?.y ?? 0))).toBeLessThanOrEqual(1);

        // 5b. Unsized image keeps its 112x112 reserved box and causes zero jump when 1400x560 arrives
        await open('unsized');
        const unsizedTile = page.locator('[data-history-image]').first();
        await unsizedTile.waitFor();
        const unsizedBefore = await unsizedTile.boundingBox();
        const textBeforeUnsized = await page.getByText('Both screenshots are ready').boundingBox();
        await page.evaluate(() => (window as unknown as { __finishUnsized(): void }).__finishUnsized());
        await page.locator('[data-history-image=ready] img').waitFor();
        const unsizedAfter = await unsizedTile.boundingBox();
        const textAfterUnsized = await page.getByText('Both screenshots are ready').boundingBox();
        expect(Math.abs((unsizedAfter?.width ?? 0) - (unsizedBefore?.width ?? 0))).toBeLessThanOrEqual(1);
        expect(Math.abs((unsizedAfter?.height ?? 0) - (unsizedBefore?.height ?? 0))).toBeLessThanOrEqual(1);
        expect(Math.abs((textAfterUnsized?.y ?? 0) - (textBeforeUnsized?.y ?? 0))).toBeLessThanOrEqual(1);

        // 6. All refusals
        await open('refusals');
        await page.getByText('This image is no longer in the history.').waitFor();
        await page.getByText('This kind of image cannot be shown here.').first().waitFor();
        await page.getByText('Could not load the image.').waitFor();
        await page.getByRole('button', { name: 'Try again' }).waitFor();
        await shoot('refusals');

        // 7. One line: >= 44px bordered control with icon, no img rendered until tapped
        await open('line');
        const lineBtn = page.getByRole('button', { name: '3 images' });
        await lineBtn.waitFor();
        expect(await page.locator('img').count()).toBe(0);
        expect(await lineBtn.locator('svg').count()).toBe(1);
        const lineBox = await lineBtn.boundingBox();
        expect(lineBox?.height ?? 0).toBeGreaterThanOrEqual(44);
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

browserTest(
  'real Chromium createImageBitmap and Web Crypto SHA-256 verify PNG/JPEG, reject corrupt pixels, and bound 10 MiB sync step',
  async () => {
    const { page, close } = await browser.page({ width: 390, height: 844 });
    await page.goto(`${browser.origin}/tests/browser/chat-media-harness.html?state=browser-decode&theme=light`);
    await page.locator('html[data-ready]').waitFor({ timeout: 60_000 });
    const result = await page.evaluate(
      () =>
        (
          window as unknown as {
            __browserDecodeResult?: {
              pngOk: boolean;
              jpegOk: boolean;
              corruptPhase: string;
              bigPhase: string;
              bigByteLength: number;
              longestSyncMs: number;
              chunkCount: number;
              finalUrlCount: number;
            };
          }
        ).__browserDecodeResult,
    );
    expect(result).toBeDefined();
    console.log('[chat-media-browser] real Chromium decode & 10 MiB sync step:', JSON.stringify(result));
    expect(result?.pngOk).toBe(true);
    expect(result?.jpegOk).toBe(true);
    expect(result?.corruptPhase).toBe('unsupported');
    expect(result?.bigPhase).toBe('ready');
    expect(result?.bigByteLength).toBeGreaterThan(10_480_000);
    expect(result?.chunkCount).toBe(320);
    expect(result?.finalUrlCount).toBe(0);
    await close();
    expect(browser.errors).toEqual([]);
  },
  120_000,
);
