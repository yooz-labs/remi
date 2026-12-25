import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBrowser } from '../helpers/app-browser';

const capture = process.env['REMI_BROWSER_TESTS'] === '1' ? test : test.skip;
capture('renders session actions and verifies dismissal and explicit Copy', async () => {
  const temp = await mkdtemp(join(tmpdir(), 's6-browser-'));
  let browser: Awaited<ReturnType<typeof startAppBrowser>> | undefined;
  try {
    browser = await startAppBrowser(temp);
    const output = process.env['REMI_BROWSER_ARTIFACTS'] ?? temp;
    await mkdir(output, { recursive: true });
    const storageChecks: string[] = [];
    for (const width of [390, 1280]) {
      const view = await browser.page({ width, height: 844 });
      const { page } = view;
      try {
        await page.addInitScript(() => {
          const copied: string[] = [];
          Object.defineProperty(navigator, 'clipboard', { value: {
            writeText: async (value: string) => { copied.push(value); },
          } });
          Object.defineProperty(window, 'fixtureCopies', { value: copied });
        });
        for (const theme of ['light', 'dark']) {
          for (const state of ['legacy', 'ready', 'compacting', 'refused', 'unconfirmed', 'summary', 'brief']) {
            await page.goto(`${browser.origin}/tests/browser/session-actions-harness.html?state=${state}&theme=${theme}`);
            const menu = page.getByRole('button', { name: 'More options' });
            await menu.click();
            const compact = page.getByRole('button', { name: 'Compact now' });
            const brief = page.getByRole('button', { name: 'Handoff brief' });
            if (state === 'legacy') {
              expect(await compact.count()).toBe(0);
              expect(await brief.count()).toBe(0);
            } else if (state !== 'ready') {
              await (state === 'brief' ? brief : compact).click();
              if (state === 'compacting') {
                await menu.click();
                expect(await page.getByRole('button', { name: 'Compacting…' }).isDisabled()).toBe(true);
                expect(await page.locator('main').getAttribute('data-sends')).toBe('1');
              } else if (state === 'summary' || state === 'brief') {
                await page.getByRole('dialog').waitFor();
                await page.getByText(state === 'brief' ? /BRIEF_SENTINEL/ : /SUMMARY_SENTINEL/).waitFor();
              } else {
                await page.getByRole('status').waitFor();
              }
            } else {
              await page.getByText('Context used', { exact: true }).waitFor();
            }
            if (state === 'ready') {
              await compact.focus();
              await page.keyboard.press('Escape');
              expect(await menu.evaluate((element) => document.activeElement === element)).toBe(true);
              await menu.click();
            }
            await page.screenshot({ path: join(output, `${width}-${theme}-${state}.png`) });
            if (state === 'summary' || state === 'brief') {
              const bench = () => page.evaluate(async () => ({
                copies: (window as Window & { fixtureCopies?: string[] }).fixtureCopies?.length,
                storage: [JSON.stringify(localStorage), JSON.stringify(sessionStorage)],
                databases: (await indexedDB.databases()).map((database) => database.name),
                cache: await caches.keys(),
              }));
              const before = await bench();
              expect(before.copies).toBe(0);
              expect(before.storage).toEqual(['{}', '{}']);
              expect(before.databases).toEqual([]);
              expect(before.cache).toEqual([]);
              expect(await page.getByRole('dialog').evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
              const copy = page.getByRole('button', { name: 'Copy', exact: true });
              await copy.click();
              await page.getByRole('dialog').getByRole('status').getByText('Copied to clipboard.').waitFor();
              await page.evaluate(() => {
                navigator.clipboard.writeText = async () => { throw new Error('Denied'); };
              });
              await copy.click();
              await page.getByRole('dialog').getByRole('status').getByText('Could not copy to clipboard.').waitFor();
              await page.evaluate(() => { Reflect.deleteProperty(navigator.clipboard, 'writeText'); });
              await copy.click();
              await page.getByRole('dialog').getByRole('status').getByText('Could not copy to clipboard.').waitFor();
              await page.keyboard.press('Escape');
              expect(await page.getByRole('dialog').count()).toBe(0);
              expect(await page.getByText(/_SENTINEL/).count()).toBe(0);
              expect(await menu.evaluate((element) => document.activeElement === element)).toBe(true);
              expect(await bench()).toEqual({ ...before, copies: 1 });
              storageChecks.push(`${width} ${theme} ${state}: storage and caches empty, one explicit clipboard write, focus returned`);
            }
          }
        }
      } finally {
        await view.close();
      }
    }
    expect(browser.errors).toEqual([]);
    await writeFile(join(output, 'storage.txt'), storageChecks.join('\n') + '\n');
  } finally {
    await browser?.close();
    await rm(temp, { recursive: true, force: true });
  }
}, 120_000);
