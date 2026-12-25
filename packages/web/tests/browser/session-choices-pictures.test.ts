/** Capture the real new-session sheet in both themes and all three requested widths. */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBrowser } from '../helpers/app-browser';

const capture = process.env['REMI_BROWSER_TESTS'] === '1' ? test : test.skip;

capture('new-session model picker pictures and phone keyboard layout', async () => {
  const temp = mkdtempSync(join(tmpdir(), 's4-pictures-'));
  let browser: Awaited<ReturnType<typeof startAppBrowser>> | undefined;
  try {
    browser = await startAppBrowser(temp);
    const output = process.env['REMI_BROWSER_ARTIFACTS'] ?? mkdtempSync(join(tmpdir(), 's4-captures-'));
    mkdirSync(output, { recursive: true });
    console.log(`Session controls pictures: ${output}`);
    for (const width of [390, 768, 1280]) {
      const view = await browser.page({ width, height: 844 });
      const { page } = view;
      try {
        for (const theme of ['light', 'dark']) {
          for (const [state, shown] of [
            ['claude-report', 'claude-sonnet-5-6 · High'],
            ['agy-report', 'gemini-4-neon-high'],
            ['absent-report', 'Model unreported'],
          ]) {
            await page.goto(`${browser.origin}/tests/browser/session-choices-harness.html?state=${state}&theme=${theme}`);
            await page.getByText(shown, { exact: true }).waitFor();
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            await page.screenshot({ path: join(output, `${width}-${theme}-${state}.png`), animations: 'disabled' });
            await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
            const header = page.locator('header');
            expect(await header.evaluate((node) => {
              const bounds = node.getBoundingClientRect();
              return bounds.left >= 0 && bounds.right <= window.innerWidth &&
                [node, ...node.querySelectorAll('p')].every(
                  (element) => element.scrollWidth <= element.clientWidth + 1,
                );
            }), `${width}px ${theme} ${state} at 200% font size`).toBe(true);
          }
          for (const state of [
            'default', 'chosen', 'many', 'signed-out', 'unavailable', 'refused',
            'claude-default', 'claude-choice', 'agy-choice',
          ]) {
            await page.goto(`${browser.origin}/tests/browser/session-choices-harness.html?state=${state}&theme=${theme}`);
            const defaultModel = page.getByRole('radio', { name: 'Default', exact: true });
            await defaultModel.waitFor();
            if (state === 'chosen') {
              await defaultModel.focus();
              await defaultModel.press('ArrowDown');
              expect(await page.getByRole('radio', { name: 'GPT-6 Sol' }).isChecked()).toBe(true);
              const low = page.getByRole('radio', { name: 'Low' });
              expect(await low.isChecked()).toBe(true);
              await low.press('ArrowRight');
              expect(await page.getByRole('radio', { name: 'High' }).isChecked()).toBe(true);
            }
            if (state === 'claude-choice') {
              await page.getByRole('radio', { name: 'Claude Sonnet' }).check();
              await page.getByRole('radio', { name: 'High', exact: true }).check();
            }
            if (state === 'agy-choice') {
              await page.getByRole('radio', { name: 'Gemini Neon (High)' }).check();
              expect(await page.getByRole('group', { name: 'Effort', exact: true }).count()).toBe(0);
            }
            if (state === 'claude-default') {
              expect(await defaultModel.isChecked()).toBe(true);
              expect(await page.getByRole('group', { name: 'Model', exact: true }).getByRole('radio').count()).toBe(1);
            }
            if (state === 'many') {
              const model = page.getByRole('radio', { name: 'GPT-6 Sol', exact: true });
              await model.check();
              const search = page.getByRole('searchbox', { name: 'Search models' });
              const status = page.getByRole('status');
              const liveRegion = await status.elementHandle();
              await search.fill('not a model');
              expect(await status.textContent()).toBe('No matching models.');
              expect(await status.evaluate((node, previous) => node === previous, liveRegion)).toBe(true);
              await search.fill('luna');
              expect(await model.isChecked()).toBe(true);
              expect(await page.getByRole('radio', { name: /^GPT-6/ }).first().getAttribute('aria-label')).toBe('GPT-6 Sol');
              expect(await page.getByRole('radio', { name: /^GPT-6 Luna/ }).count()).toBe(9);
            }
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            await page.screenshot({ path: join(output, `${width}-${theme}-${state}.png`), animations: 'disabled' });
            if (width !== 390) continue;
            const showEffort = state === 'chosen' || state === 'many';
            if (showEffort) {
              for (const name of ['GPT-6 Luna', 'High']) {
                const radio = page.getByRole('radio', { name, exact: true });
                expect(await radio.evaluate((node) => node.closest('label')?.getBoundingClientRect().height))
                  .toBeGreaterThanOrEqual(44);
              }
            }
            await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
            const sheet = page.getByTestId('new-session-sheet');
            expect(await sheet.evaluate((node) => {
              const bounds = node.getBoundingClientRect();
              return bounds.left >= 0 && bounds.right <= window.innerWidth &&
                [...node.querySelectorAll('fieldset, label, button, [role="radiogroup"]'), node].every(
                  (element) => element.scrollWidth <= element.clientWidth + 1,
                );
            }), `${width}px ${theme} ${state} at 200% font size`).toBe(true);
            if (showEffort) {
              await page.getByRole('radio', { name: 'High', exact: true }).scrollIntoViewIfNeeded();
              await page.screenshot({ path: join(output, `${width}-${theme}-${state}-200pct.png`), animations: 'disabled' });
            }
          }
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
}, 150_000);
