import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBrowser } from '../helpers/app-browser';

const render = process.env['REMI_BROWSER_TESTS'] === '1' ? test : test.skip;

render('composer model chip and fixed-profile picker in both themes and widths', async () => {
  const temp = mkdtempSync(join(tmpdir(), 's5-pictures-'));
  let browser: Awaited<ReturnType<typeof startAppBrowser>> | undefined;
  try {
    browser = await startAppBrowser(temp);
    const output = process.env['REMI_BROWSER_ARTIFACTS'] ?? mkdtempSync(join(tmpdir(), 's5-captures-'));
    mkdirSync(output, { recursive: true });
    for (const width of [390, 1280]) {
      const { page, close } = await browser.page({ width, height: 844 });
      try {
        for (const theme of ['light', 'dark']) {
          for (const state of ['reported', 'pending', 'claude', 'unreported', 'picker', 'refused', 'uncertain']) {
            await page.goto(`${browser.origin}/tests/browser/composer-model-selection-harness.html?state=${state}&theme=${theme}`);
            await page.locator('[data-message-box]').fill('Check the result of this message.');
            const choose = page.getByRole('button', { name: /Choose model/ });
            const attach = page.getByRole('button', { name: 'Attach', exact: true });
            const send = page.getByRole('button', { name: /Send message/ });
            await attach.waitFor();
            await send.waitFor();
            if (width === 390) {
              const field = await page.locator('[data-message-box]').boundingBox();
              const attachBounds = await attach.boundingBox();
              const sendBounds = await send.boundingBox();
              if (!field || !attachBounds || !sendBounds) throw new Error('Missing composer controls');
              expect(field.width).toBeGreaterThan(350);
              expect(field.y + field.height).toBeLessThanOrEqual(attachBounds.y);
              expect(attachBounds.x + attachBounds.width).toBeLessThan(sendBounds.x);
              expect(sendBounds.x + sendBounds.width).toBeLessThanOrEqual(width);
              expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
            }
            if (state === 'reported' || state === 'picker') {
              expect(await choose.locator('.lucide-clock').count()).toBe(0);
            }
            if (state === 'pending' || state === 'refused' || state === 'uncertain') {
              const prefix = state === 'pending' ? 'Next:' : state === 'refused' ? 'Reselect:' : 'Unconfirmed:';
              expect(await choose.getAttribute('aria-label')).toContain(prefix);
              expect(await page.locator('header').textContent()).toBe('Reported model · gemini-4-neon-high');
              expect(await choose.locator('.lucide-clock').count()).toBe(state === 'pending' ? 1 : 0);
            }
            if (state === 'picker') {
              await choose.click();
              await page.getByRole('dialog').getByText('Workshop profile', { exact: false }).waitFor();
              expect(await page.getByRole('radio', { name: 'Use session model' }).isVisible()).toBe(true);
            } else if (state === 'claude' || state === 'unreported') {
              expect(await choose.count()).toBe(0);
            }
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            await page.screenshot({ path: join(output, `${width}-${theme}-${state}.png`), animations: 'disabled' });
            if (state === 'picker') {
              await page.keyboard.press('Escape');
              expect(await page.getByRole('dialog').count()).toBe(0);
              expect(await choose.evaluate((node) => node === document.activeElement)).toBe(true);
              await choose.click();
              const dialog = page.getByRole('dialog');
              await dialog.evaluate((node) => node.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null })));
              expect(await dialog.isVisible()).toBe(true);
              await choose.click();
              expect(await dialog.count()).toBe(0);
              await choose.click();
              await page.locator('main').click({ position: { x: 5, y: 5 } });
              expect(await dialog.count()).toBe(0);
            }
          }
        }
        if (width === 390) {
          const longModel = 'claude-sonnet-5-6-with-an-unusually-long-readonly-model-identifier-for-truncation-check';
          await page.goto(
            `${browser.origin}/tests/browser/composer-model-selection-harness.html?state=claude&theme=light&model=${encodeURIComponent(longModel)}`,
          );
          const chip = page.locator(`span[title="${longModel}"]`);
          const attach = page.getByRole('button', { name: 'Attach', exact: true });
          const send = page.getByRole('button', { name: /Send message/ });
          await chip.waitFor();
          await attach.waitFor();
          await send.waitFor();
          expect(await page.getByRole('button', { name: /Choose model/ }).count()).toBe(0);
          const chipBounds = await chip.boundingBox();
          const attachBounds = await attach.boundingBox();
          const sendBounds = await send.boundingBox();
          if (!chipBounds || !attachBounds || !sendBounds) throw new Error('Missing long read-only composer controls');
          expect(attachBounds.x + attachBounds.width).toBeLessThanOrEqual(chipBounds.x);
          expect(chipBounds.x + chipBounds.width).toBeLessThanOrEqual(sendBounds.x);
          expect(sendBounds.x + sendBounds.width).toBeLessThanOrEqual(width);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          const metrics = await chip.evaluate((node) => {
            const style = getComputedStyle(node);
            return {
              display: style.display,
              overflowX: style.overflowX,
              textOverflow: style.textOverflow,
              clientWidth: node.clientWidth,
              scrollWidth: node.scrollWidth,
            };
          });
          expect(metrics.display).toBe('block');
          expect(metrics.overflowX).toBe('hidden');
          expect(metrics.textOverflow).toBe('ellipsis');
          expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
        }
      } finally {
        await close();
      }
    }
    expect(browser.errors).toEqual([]);
  } finally {
    await browser?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 60_000);
