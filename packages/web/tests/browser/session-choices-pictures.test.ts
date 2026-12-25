/** Capture the real new-session sheet in both themes and all three requested widths. */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBrowser } from '../helpers/app-browser';

const capture = process.env['REMI_S3B_PICTURES'] === '1' ? test : test.skip;
const output = process.env['REMI_BROWSER_ARTIFACTS'] ?? '/Volumes/S1/yooz/remi/artifacts/session-controls-s3b';

capture('new-session model picker pictures and phone keyboard layout', async () => {
  const temp = mkdtempSync(join(tmpdir(), 's3b-pictures-'));
  let browser: Awaited<ReturnType<typeof startAppBrowser>> | undefined;
  try {
    browser = await startAppBrowser(temp);
    mkdirSync(output, { recursive: true });
    for (const width of [390, 768, 1280]) {
      const view = await browser.page({ width, height: 844 });
      const { page } = view;
      try {
        for (const theme of ['light', 'dark']) {
          for (const state of ['default', 'chosen', 'many', 'signed-out', 'unavailable', 'refused']) {
            await page.goto(`${browser.origin}/tests/browser/session-choices-harness.html?state=${state}&theme=${theme}`);
            const defaultModel = page.getByRole('radio', { name: /^Default The model/ });
            await defaultModel.waitFor();
            if (state === 'chosen') {
              await defaultModel.focus();
              await defaultModel.press('ArrowDown');
              expect(await page.getByRole('radio', { name: 'GPT-6 Sol Default model' }).isChecked()).toBe(true);
              const low = page.getByRole('radio', { name: 'Low' });
              expect(await low.isChecked()).toBe(true);
              await low.press('ArrowRight');
              expect(await page.getByRole('radio', { name: 'High' }).isChecked()).toBe(true);
            }
            if (state === 'many') {
              await page.getByRole('searchbox', { name: 'Search models' }).fill('luna');
              expect(await page.getByRole('radio', { name: 'GPT-6 Sol Default model' }).count()).toBe(0);
              expect(await page.getByRole('radio', { name: /^GPT-6 Luna/ }).count()).toBe(9);
            }
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            await page.screenshot({ path: join(output, `${width}-${theme}-${state}.png`), animations: 'disabled' });
          }
        }
        if (width === 390) {
          await page.getByRole('radio', { name: /^Default The model/ }).waitFor();
          expect(await page.getByRole('radio', { name: /^Default The model/ }).evaluate(
            (radio) => radio.closest('label')?.getBoundingClientRect().height,
          )).toBeGreaterThanOrEqual(44);
          await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
          const groupsFit = await page.locator('fieldset').evaluateAll(
            (groups) => groups.every((group) => group.scrollWidth <= group.clientWidth),
          );
          expect(groupsFit).toBe(true);
          await page.getByRole('button', { name: 'Start', exact: true }).last().scrollIntoViewIfNeeded();
          expect(await page.getByText('That model is no longer offered. Pick another one.').isVisible()).toBe(true);
        }
      } finally {
        await view.close();
      }
    }
    expect(browser.errors).toEqual([]);
  } finally {
    await browser?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 90_000);
